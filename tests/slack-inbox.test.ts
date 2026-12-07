import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { handleInboundMessage } from "../src/jobs/handle-message.ts";
import { handleSlackEvent } from "../src/jobs/handle-slack-event.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { createApp, type WebhookConfig } from "../src/webhooks/app.ts";
import { FakeSlack } from "../src/integrations/slack/fake.ts";
import { slackSignature } from "../src/integrations/slack/verify.ts";
import { activeInbox, type Inbox } from "../src/slack-inbox/inbox.ts";
import { ACTION, VIEW, encodeValue } from "../src/slack-inbox/blocks.ts";
import { PermanentSendError } from "../src/channels/types.ts";
import type { PipelineDeps } from "../src/core/pipeline.ts";
import { loadClientConfig } from "../src/config/client.ts";
import { addApprovedArticle, classification, fakeAnswerer, fakeClassifier, reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});

const INBOX = "CINBOX001";
const FEED = "CFEED0001";
let slack: FakeSlack;
let inbox: Inbox;
let sent: { to: string; body: string }[];
let sendFails: Error | null;
const senders = {
  whatsapp: {
    channel: "whatsapp" as const,
    async send(m: { customerHandle: string; body: string }) {
      if (sendFails) throw sendFails;
      sent.push({ to: m.customerHandle, body: m.body });
      return { providerMessageId: `wamid.${sent.length}.${Date.now()}` };
    },
  },
};

beforeEach(async () => {
  await reset(db);
  slack = new FakeSlack({ U1: "Ali", U2: "Sara" });
  inbox = { slack, settings: { channelId: INBOX, mirrorAll: false, businessName: "Example Shop" } };
  sent = [];
  sendFails = null;
});

const refund: PipelineDeps = {
  classifier: fakeClassifier(classification({ intent: "refund_or_money", flags: ["money_request"], summaryForStaff: "Wants a refund for order 1001", customerWants: "Money back" })),
  answerer: fakeAnswerer({ canAnswer: true, reply: "We will refund your order today.", citations: [], confidence: "low" }),
  orders: null,
};

async function customer(body: string, handle = "+923001112222") {
  const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "Ayesha", customerHandle: handle });
  const { messageId } = await insertInboundMessage(db, { conversationId, channel: "whatsapp", body });
  return { conversationId, messageId };
}

async function escalated() {
  const { conversationId, messageId } = await customer("I want a refund now");
  const r = await handleInboundMessage(db, messageId, { pipeline: refund, senders, notify: null, inbox });
  const parent = slack.posts.find((p) => p.channel === INBOX && !p.threadTs)!;
  const { rows } = await db.query("select id from decisions where message_id = $1", [messageId]);
  return { conversationId, messageId, parent, decisionId: rows[0].id as string, result: r };
}

async function slackEvent(kind: string, payload: unknown): Promise<string> {
  const id = `ev-${Math.random()}`;
  await db.query("insert into slack_events (event_id, kind, payload) values ($1, $2, $3)", [id, kind, JSON.stringify(payload)]);
  return id;
}
const button = (actionId: string, conversationId: string, decisionId: string | null, parentTs: string, user = "U1") => ({
  type: "block_actions",
  user: { id: user },
  trigger_id: "trig-1",
  container: { channel_id: INBOX, message_ts: parentTs },
  actions: [{ action_id: actionId, value: encodeValue({ c: conversationId, d: decisionId }) }],
});

describe("Slack inbox: handoff threads", () => {
  it("opens one thread per handed-off conversation, starting with the transcript, and audits the post", async () => {
    const { conversationId, parent, result } = await escalated();
    expect(parent.text).toContain("needs a person");
    expect(JSON.stringify(parent.blocks)).toContain("Wants a refund for order 1001");
    const thread = slack.thread(INBOX, parent.ts);
    expect(JSON.stringify(thread[0]!.blocks)).toContain("Customer: I want a refund now");
    const { rows } = await db.query("select slack_channel_id, slack_thread_ts from conversations where id = $1", [conversationId]);
    expect(rows[0]).toEqual({ slack_channel_id: INBOX, slack_thread_ts: parent.ts });
    expect(result.status === "processed" && result.staffAlert?.slack).toBe(1);
    const audit = await db.query("select staff_alert from decisions");
    expect(audit.rows[0].staff_alert).toMatchObject({ slack: 1 });
  });

  it("posts every later customer message into the thread, even while a person has taken over", async () => {
    const { conversationId, parent, decisionId } = await escalated();
    await handleSlackEvent(db, await slackEvent("block_actions", button(ACTION.takeOver, conversationId, decisionId, parent.ts)), { inbox, senders });
    const { messageId } = await customer("Hello? Anyone there?");
    const r = await handleInboundMessage(db, messageId, { pipeline: refund, senders, notify: null, inbox });
    expect(r.status).toBe("skipped");
    const last = slack.thread(INBOX, parent.ts).at(-1)!;
    expect(last.text).toBe("Customer: Hello? Anyone there?");
    // Only one thread, never a second parent.
    expect(slack.posts.filter((p) => p.channel === INBOX && !p.threadTs)).toHaveLength(1);
  });

  it("does not post the same message twice when the job is retried", async () => {
    const { conversationId, parent } = await escalated();
    const { messageId } = await customer("second message");
    await handleInboundMessage(db, messageId, { pipeline: refund, senders, notify: null, inbox });
    const before = slack.thread(INBOX, parent.ts).filter((p) => p.text.includes("second message")).length;
    const { mirrorMessages } = await import("../src/slack-inbox/inbox.ts");
    await mirrorMessages(db, inbox, conversationId, [messageId]);
    expect(slack.thread(INBOX, parent.ts).filter((p) => p.text.includes("second message"))).toHaveLength(before);
  });

  it("the staff WhatsApp and email alerts link straight to the conversation's thread", async () => {
    const templates: { bodyParams: string[] }[] = [];
    const emails: { body: string }[] = [];
    const { messageId } = await customer("I want a refund now");
    await handleInboundMessage(db, messageId, {
      pipeline: refund,
      senders,
      inbox,
      notify: { sendEmail: async (m) => (emails.push(m), { ok: true }), sendTemplate: async (s) => void templates.push(s) },
    });
    const parent = slack.posts.find((p) => p.channel === INBOX && !p.threadTs)!;
    const link = `https://demo.slack.com/archives/${INBOX}/p${parent.ts.replace(".", "")}`;
    for (const t of templates) expect(t.bodyParams[2]).toBe(link);
    for (const e of emails) expect(e.body).toContain(link);
    expect(templates.length + emails.length).toBeGreaterThan(0);
  });

  it("if Slack cannot give a thread link, the alerts still go out with the channel link", async () => {
    const templates: { bodyParams: string[] }[] = [];
    slack.permalink = async () => {
      throw new Error("ratelimited");
    };
    const { messageId } = await customer("I want a refund now");
    const r = await handleInboundMessage(db, messageId, { pipeline: refund, senders, inbox, notify: { sendEmail: async () => ({ ok: true }), sendTemplate: async (s) => void templates.push(s) } });
    expect(r.status === "processed" && r.staffAlert?.slack).toBe(1);
    for (const t of templates) expect(t.bodyParams[2]).toMatch(/^https:\/\/slack\.com\/app_redirect\?channel=|^Slack$/);
  });

  it("a Slack outage never blocks the reply or the audit", async () => {
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    slack.failNext = new Error("slack down");
    const { messageId } = await customer("I want a refund now");
    const r = await handleInboundMessage(db, messageId, { pipeline: refund, senders, notify: null, inbox });
    expect(r.status).toBe("processed");
    // The autopilot holding message still went out.
    expect(sent).toHaveLength(1);
  });

  it("mirrorAll gives every conversation a live thread in the feed channel, with the AI's replies", async () => {
    inbox = { slack, settings: { channelId: INBOX, mirrorAll: true, feedChannelId: FEED, businessName: "Example Shop" } };
    await db.query("insert into settings (key, value) values ('mode', '\"autopilot\"')");
    const articleId = await addApprovedArticle(db, "Delivery", "We deliver in 2 to 3 working days.");
    const { messageId } = await customer("How long is delivery?");
    await handleInboundMessage(db, messageId, {
      pipeline: {
        classifier: fakeClassifier(classification()),
        answerer: fakeAnswerer({ canAnswer: true, reply: "We deliver in 2 to 3 working days.", citations: [{ articleId, quote: "We deliver in 2 to 3 working days." }], confidence: "high" }),
        orders: null,
      },
      senders,
      notify: null,
      inbox,
    });
    const feedParent = slack.posts.find((p) => p.channel === FEED && !p.threadTs)!;
    expect(slack.thread(FEED, feedParent.ts).map((p) => p.text)).toEqual(["Customer: How long is delivery?", "AI: We deliver in 2 to 3 working days."]);
    // No handoff, so nothing in the inbox channel.
    expect(slack.posts.filter((p) => p.channel === INBOX)).toHaveLength(0);
  });
});

describe("Slack inbox: module off", () => {
  const config = (modules: string[], slackInbox?: object) =>
    loadClientConfig({ businessName: "Shop", languages: ["en"], timezone: "Asia/Karachi", staff: [{ name: "O", email: "o@shop.pk" }], handoff: "alert", modules, slackInbox });

  it("is off unless built in, configured, switched on, and given a token", async () => {
    const fake = new FakeSlack();
    expect(await activeInbox(db, fake, config([]))).toBeNull();
    expect(await activeInbox(db, fake, config(["slack_inbox"]))).toBeNull();
    const built = config(["slack_inbox"], { channelId: INBOX });
    expect(await activeInbox(db, fake, built)).toBeNull(); // not switched on in settings
    await db.query("insert into settings (key, value) values ('modules', '[\"slack_inbox\"]')");
    expect(await activeInbox(db, null, built)).toBeNull(); // no token
    expect(await activeInbox(db, fake, built)).not.toBeNull();
  });

  it("with the inbox off, a handoff behaves exactly as before (no Slack calls)", async () => {
    const { messageId } = await customer("I want a refund now");
    const r = await handleInboundMessage(db, messageId, { pipeline: refund, senders, notify: null, inbox: null });
    expect(r.status === "processed" && r.outcome.decision).toBe("escalate");
    expect(r.status === "processed" && r.staffAlert).toBeNull();
    expect(slack.posts).toHaveLength(0);
  });
});

describe("Slack inbox: buttons", () => {
  it("Take over pauses the bot until resolved, shows who took it, and is audited", async () => {
    const { conversationId, parent, decisionId } = await escalated();
    const r = await handleSlackEvent(db, await slackEvent("block_actions", button(ACTION.takeOver, conversationId, decisionId, parent.ts)), { inbox, senders });
    expect(r.status).toBe("take_over");
    const { rows } = await db.query("select paused_until, taken_over_by, taken_over_name, status from conversations where id = $1", [conversationId]);
    expect(rows[0]).toMatchObject({ taken_over_by: "U1", taken_over_name: "Ali", status: "needs_human" });
    expect(new Date(rows[0].paused_until).getUTCFullYear()).toBe(9999);
    expect(JSON.stringify(slack.updates.at(-1)!.blocks)).toContain("Taken over by Ali");
    const audit = await db.query("select slack_user_id, slack_user_name, action from staff_actions");
    expect(audit.rows).toEqual([{ slack_user_id: "U1", slack_user_name: "Ali", action: "take_over" }]);
  });

  it("a second Take over tells the person who already has it", async () => {
    const { conversationId, parent, decisionId } = await escalated();
    await handleSlackEvent(db, await slackEvent("block_actions", button(ACTION.takeOver, conversationId, decisionId, parent.ts, "U1")), { inbox, senders });
    await handleSlackEvent(db, await slackEvent("block_actions", button(ACTION.takeOver, conversationId, decisionId, parent.ts, "U2")), { inbox, senders });
    expect(slack.ephemerals.at(-1)).toMatchObject({ user: "U2", text: "Already taken over by Ali." });
    const { rows } = await db.query("select taken_over_name from conversations where id = $1", [conversationId]);
    expect(rows[0].taken_over_name).toBe("Ali");
  });

  it("Resolve un-pauses, marks it resolved, updates the card, and is audited", async () => {
    const { conversationId, parent, decisionId } = await escalated();
    await handleSlackEvent(db, await slackEvent("block_actions", button(ACTION.takeOver, conversationId, decisionId, parent.ts)), { inbox, senders });
    await handleSlackEvent(db, await slackEvent("block_actions", button(ACTION.resolve, conversationId, decisionId, parent.ts, "U2")), { inbox, senders });
    const { rows } = await db.query("select paused_until, taken_over_by, status from conversations where id = $1", [conversationId]);
    expect(rows[0]).toEqual({ paused_until: null, taken_over_by: null, status: "resolved" });
    expect(JSON.stringify(slack.updates.at(-1)!.blocks)).toContain("Resolved by Sara");
    const audit = await db.query("select action from staff_actions order by at");
    expect(audit.rows.map((r) => r.action)).toEqual(["take_over", "resolve"]);
  });

  it("Send suggestion: the confirm modal shows the suggestion and calls out money; confirming sends it as a person", async () => {
    const { conversationId, parent, decisionId } = await escalated();
    const { openSuggestionModal, BlockActionsPayload } = await import("../src/slack-inbox/actions.ts");
    const opened = await openSuggestionModal(db, slack, BlockActionsPayload.parse(button(ACTION.sendSuggestion, conversationId, decisionId, parent.ts)));
    expect(opened).toEqual({ opened: true });
    const view = slack.views[0]!.view;
    expect(JSON.stringify(view)).toContain("We will refund your order today.");
    expect(JSON.stringify(view)).toContain("commits to money");

    const r = await handleSlackEvent(
      db,
      await slackEvent("view_submission", { type: "view_submission", user: { id: "U1" }, view: { callback_id: VIEW.sendSuggestion, private_metadata: (view as { private_metadata: string }).private_metadata } }),
      { inbox, senders, notify: null },
    );
    expect(r.status).toBe("delivered");
    expect(sent).toEqual([{ to: "+923001112222", body: "We will refund your order today." }]);
    const msg = await db.query("select author, delivery_status from messages where direction = 'outbound' and author = 'human'");
    expect(msg.rows).toEqual([{ author: "human", delivery_status: "delivered" }]);
    const audit = await db.query("select action, detail from staff_actions where action = 'send_suggestion'");
    expect(audit.rows[0].detail).toMatchObject({ decisionId, moneyCommitment: true });
  });
});

describe("Slack inbox: staff replies in the thread", () => {
  const reply = (threadTs: string, text: string, ts = `${Date.now()}.${Math.floor(Math.random() * 1e6)}`) => ({
    type: "message",
    channel: INBOX,
    user: "U1",
    text,
    ts,
    thread_ts: threadTs,
  });

  it("relays a staff reply to the customer as a human message, takes the conversation over, and audits it", async () => {
    const { conversationId, parent } = await escalated();
    const r = await handleSlackEvent(db, await slackEvent("thread_message", reply(parent.ts, "Hi Ayesha, I am checking your order now.")), { inbox, senders, notify: null });
    expect(r.status).toBe("delivered");
    expect(sent.at(-1)).toEqual({ to: "+923001112222", body: "Hi Ayesha, I am checking your order now." });
    const { rows } = await db.query("select taken_over_name from conversations where id = $1", [conversationId]);
    expect(rows[0].taken_over_name).toBe("Ali");
    const audit = await db.query("select slack_user_id, slack_user_name, action from staff_actions where action = 'reply'");
    expect(audit.rows).toEqual([{ slack_user_id: "U1", slack_user_name: "Ali", action: "reply" }]);
    // Not echoed back into the thread it was typed in.
    expect(slack.thread(INBOX, parent.ts).some((p) => p.text.startsWith("Staff:"))).toBe(false);
  });

  it("relays one Slack message once, however often it is delivered", async () => {
    const { parent } = await escalated();
    const ev = reply(parent.ts, "On it", "1700000999.000001");
    await handleSlackEvent(db, await slackEvent("thread_message", ev), { inbox, senders, notify: null });
    const again = await handleSlackEvent(db, await slackEvent("thread_message", ev), { inbox, senders, notify: null });
    expect(again.status).toBe("duplicate");
    expect(sent.filter((s) => s.body === "On it")).toHaveLength(1);
  });

  it("explains in the thread when WhatsApp's 24-hour window has closed, and alerts staff", async () => {
    const { parent } = await escalated();
    sendFails = new PermanentSendError("outside the 24-hour window", "outside_service_window");
    const templates: { bodyParams: string[] }[] = [];
    const r = await handleSlackEvent(db, await slackEvent("thread_message", reply(parent.ts, "Sorry for the wait")), {
      inbox,
      senders,
      notify: { sendEmail: async () => ({ ok: true }), sendTemplate: async (s) => void templates.push(s) },
    });
    expect(r.status).toBe("failed");
    expect(slack.thread(INBOX, parent.ts).at(-1)!.text).toContain("more than 24 hours");
    // The failed-delivery path ran for the staff reply.
    expect(templates).toHaveLength(1);
    // ...and that alert opens the conversation's own thread.
    expect(templates[0]!.bodyParams[2]).toBe(`https://demo.slack.com/archives/${INBOX}/p${parent.ts.replace(".", "")}`);
    const { rows } = await db.query("select failure_alerted_at is not null as alerted from messages where author = 'human'");
    expect(rows[0].alerted).toBe(true);
  });

  it("does not send internal notes (starting with //)", async () => {
    const { parent } = await escalated();
    const r = await handleSlackEvent(db, await slackEvent("thread_message", reply(parent.ts, "// checking with the warehouse first")), { inbox, senders, notify: null });
    expect(r.status).toBe("internal_note");
    expect(sent).toHaveLength(0);
  });
});

describe("Slack inbox: email customers", () => {
  const saved = { from: process.env.EMAIL_FROM_ADDRESS, domain: process.env.EMAIL_INBOUND_DOMAIN };
  let mails: import("../src/channels/types.ts").OutboundMessage[];
  const emailSenders = {
    email: {
      channel: "email" as const,
      async send(m: import("../src/channels/types.ts").OutboundMessage) {
        mails.push(m);
        return { providerMessageId: `resend-${mails.length}` };
      },
    },
  };
  beforeEach(() => {
    mails = [];
    process.env.EMAIL_FROM_ADDRESS = "support@shop.example";
    process.env.EMAIL_INBOUND_DOMAIN = "inbound.shop.example";
  });
  afterAll(() => {
    if (saved.from === undefined) delete process.env.EMAIL_FROM_ADDRESS;
    else process.env.EMAIL_FROM_ADDRESS = saved.from;
    if (saved.domain === undefined) delete process.env.EMAIL_INBOUND_DOMAIN;
    else process.env.EMAIL_INBOUND_DOMAIN = saved.domain;
  });

  async function emailHandoff() {
    const conversationId = await ensureConversation(db, { channel: "email", customerName: "Ayesha", customerHandle: "ayesha@gmail.com" });
    const { messageId } = await insertInboundMessage(db, {
      conversationId,
      channel: "email",
      body: "I want a refund for order 1001",
      providerMessageId: "pm-1",
      subject: "Refund please",
      rfcMessageId: "CAB123@mail.gmail.com",
    });
    await handleInboundMessage(db, messageId, { pipeline: refund, senders: emailSenders, notify: null, inbox });
    const parent = slack.posts.find((p) => p.channel === INBOX && !p.threadTs)!;
    const { rows } = await db.query("select id from decisions where message_id = $1", [messageId]);
    return { conversationId, parent, decisionId: rows[0].id as string };
  }

  it("an email handoff opens a thread like WhatsApp, marked as Email, with the customer's email in it", async () => {
    const { parent } = await emailHandoff();
    expect(JSON.stringify(parent.blocks)).toContain("Email · Ayesha");
    expect(JSON.stringify(slack.thread(INBOX, parent.ts)[0]!.blocks)).toContain("I want a refund for order 1001");
  });

  it("a staff reply in the thread is emailed to the customer, in the same email thread, as ordinary mail", async () => {
    const { parent } = await emailHandoff();
    const r = await handleSlackEvent(
      db,
      await slackEvent("thread_message", { type: "message", channel: INBOX, user: "U1", text: "Hi Ayesha, I have started your refund request.", ts: "1700001000.000001", thread_ts: parent.ts }),
      { inbox, senders: emailSenders, notify: null },
    );
    expect(r.status).toBe("delivered");
    const mail = mails.at(-1)!;
    expect(mail).toMatchObject({
      customerHandle: "ayesha@gmail.com",
      body: "Hi Ayesha, I have started your refund request.",
      subject: "Refund please",
      replyToRfcId: "CAB123@mail.gmail.com",
      connectionAddress: "support@inbound.shop.example",
      author: "human",
    });
  });

  it("Send suggestion works for an email customer too", async () => {
    const { conversationId, parent, decisionId } = await emailHandoff();
    const { openSuggestionModal, BlockActionsPayload } = await import("../src/slack-inbox/actions.ts");
    await openSuggestionModal(db, slack, BlockActionsPayload.parse(button(ACTION.sendSuggestion, conversationId, decisionId, parent.ts)));
    const view = slack.views[0]!.view as { private_metadata: string };
    const r = await handleSlackEvent(
      db,
      await slackEvent("view_submission", { type: "view_submission", user: { id: "U1" }, view: { callback_id: VIEW.sendSuggestion, private_metadata: view.private_metadata } }),
      { inbox, senders: emailSenders, notify: null },
    );
    expect(r.status).toBe("delivered");
    expect(mails.at(-1)).toMatchObject({ customerHandle: "ayesha@gmail.com", body: "We will refund your order today.", replyToRfcId: "CAB123@mail.gmail.com", author: "human" });
  });
});

describe("Slack webhooks", () => {
  const SECRET = "signing-secret";
  const config: WebhookConfig = { whatsappAppSecret: "a", whatsappVerifyToken: "v", postmarkWebhookToken: "p", ourEmailAddresses: [], handoff: "alert" };
  let queued: string[];
  const app = () => createApp({ db, enqueue: async () => {}, config, slack: { signingSecret: SECRET, enqueue: async (id) => void queued.push(id), slack: () => slack } });
  const post = (path: string, body: string, opts: { secret?: string; ts?: number; retry?: boolean; form?: boolean } = {}) => {
    const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
    return app().request(path, {
      method: "POST",
      headers: {
        "content-type": opts.form ? "application/x-www-form-urlencoded" : "application/json",
        "x-slack-request-timestamp": ts,
        "x-slack-signature": slackSignature(body, ts, opts.secret ?? SECRET),
        ...(opts.retry ? { "x-slack-retry-num": "1" } : {}),
      },
      body,
    });
  };
  beforeEach(() => {
    queued = [];
  });

  it("answers Slack's url_verification challenge", async () => {
    const res = await post("/webhooks/slack/events", JSON.stringify({ type: "url_verification", challenge: "abc" }));
    expect(await res.json()).toEqual({ challenge: "abc" });
  });

  it("refuses a bad or stale signature", async () => {
    expect((await post("/webhooks/slack/events", "{}", { secret: "wrong" })).status).toBe(401);
    expect((await post("/webhooks/slack/events", "{}", { ts: Math.floor(Date.now() / 1000) - 600 })).status).toBe(401);
    expect((await post("/webhooks/slack/interactions", "payload=%7B%7D", { secret: "wrong", form: true })).status).toBe(401);
  });

  it("stores and queues a staff reply in a tracked thread once, deduped by event_id", async () => {
    const { parent } = await escalated();
    const body = JSON.stringify({ type: "event_callback", event_id: "Ev1", event: { type: "message", channel: INBOX, user: "U1", text: "hi", ts: "9.1", thread_ts: parent.ts } });
    await post("/webhooks/slack/events", body);
    await post("/webhooks/slack/events", body, { retry: true });
    expect(queued).toEqual(["Ev1"]);
    const { rows } = await db.query("select kind from slack_events");
    expect(rows).toEqual([{ kind: "thread_message" }]);
  });

  it("ignores the bot's own messages, edits, untracked threads and channel chatter", async () => {
    const { parent } = await escalated();
    const ev = (event: object, id: string) => JSON.stringify({ type: "event_callback", event_id: id, event: { type: "message", channel: INBOX, user: "U1", text: "x", ts: "9.2", ...event } });
    await post("/webhooks/slack/events", ev({ bot_id: "B1", thread_ts: parent.ts }, "E1"));
    await post("/webhooks/slack/events", ev({ subtype: "message_changed", thread_ts: parent.ts }, "E2"));
    await post("/webhooks/slack/events", ev({ thread_ts: "123.456" }, "E3"));
    await post("/webhooks/slack/events", ev({}, "E4"));
    expect(queued).toEqual([]);
  });

  it("opens the Send suggestion modal inline (Slack's 3-second trigger) and queues other buttons", async () => {
    const { conversationId, parent, decisionId } = await escalated();
    const form = (p: object) => `payload=${encodeURIComponent(JSON.stringify(p))}`;
    await post("/webhooks/slack/interactions", form(button(ACTION.sendSuggestion, conversationId, decisionId, parent.ts)), { form: true });
    expect(slack.views).toHaveLength(1);
    expect(queued).toEqual([]);
    await post("/webhooks/slack/interactions", form({ ...button(ACTION.takeOver, conversationId, decisionId, parent.ts), trigger_id: "trig-2" }), { form: true });
    expect(queued).toEqual(["interaction:trig-2"]);
  });
});
