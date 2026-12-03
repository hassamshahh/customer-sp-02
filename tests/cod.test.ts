import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { syncCodOrders, type FoundOrder } from "../src/orders/cod-sync.ts";
import { codPayload, type StoreOrderInput } from "../src/orders/cod.ts";
import { processInboundMessage } from "../src/pipeline/process-message.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { getCodSettings, setSetting } from "../src/db/settings.ts";
import { PermanentSendError, TransientSendError } from "../src/channels/types.ts";
import type { TemplateSend } from "../src/channels/whatsapp/template-send.ts";
import { classification, fakeAnswerer, fakeClassifier, reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

const NOW = new Date("2026-11-10T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function order(over: Partial<StoreOrderInput> = {}): StoreOrderInput {
  return {
    externalId: "gid://shopify/Order/1",
    orderNumber: "#1041",
    customerName: "Ayesha Khan",
    phoneRaw: "0300 1234567",
    email: null,
    total: "4500.00",
    currency: "PKR",
    paymentMethods: ["Cash on Delivery (COD)"],
    items: [{ name: "Lawn suit", quantity: 2 }],
    placedAt: hoursAgo(0.2),
    cancelled: false,
    ...over,
  };
}

async function codOn(activeFrom = hoursAgo(5)) {
  await setSetting(db, "modules", ["cod"]);
  await setSetting(db, "cod", { ...(await getCodSettings(db)), activeFrom });
}

function sync(found: FoundOrder[], over: { send?: (s: TemplateSend) => Promise<{ providerMessageId: string }>; ready?: boolean; now?: Date } = {}) {
  const sent: TemplateSend[] = [];
  let n = 0;
  const run = syncCodOrders(db, {
    now: over.now ?? NOW,
    fetchOrders: async () => ({ found, errors: [] }),
    templateReady: async () => (over.ready === false ? { ready: false, reason: "not approved yet" } : { ready: true }),
    sendTemplate:
      over.send ??
      (async (s) => {
        sent.push(s);
        n += 1;
        return { providerMessageId: `wamid.cod.${n}.${s.to}` };
      }),
  });
  return { run, sent };
}

const shopify = (o: StoreOrderInput): FoundOrder => ({ source: "shopify", order: o });

async function orderRow() {
  const { rows } = await db.query("select * from store_orders order by placed_at");
  return rows;
}

describe("COD sync", () => {
  it("does nothing while the module is off", async () => {
    const { run } = sync([shopify(order())]);
    expect((await run).skipped).toBe("COD confirmation is off");
    expect(await orderRow()).toHaveLength(0);
  });

  it("stores a new COD order and sends the confirmation with three buttons", async () => {
    await codOn();
    const { run, sent } = sync([shopify(order())]);
    const r = await run;
    expect(r).toMatchObject({ fetched: 1, sent: 1, problem: null });
    const [row] = await orderRow();
    expect(row).toMatchObject({ cod_status: "awaiting", phone: "923001234567", total_cents: "450000", items_summary: "2× Lawn suit" });
    expect(row.confirmation_sent_at).not.toBeNull();
    expect(sent[0]).toMatchObject({ to: "923001234567", name: "maton_cod_confirm", bodyParams: ["Ayesha", "#1041", "Example Shop", "2× Lawn suit", "PKR 4,500"] });
    expect(sent[0]!.buttonPayloads).toEqual([codPayload(row.id, "confirm"), codPayload(row.id, "cancel"), codPayload(row.id, "talk")]);

    // The message is in the customer's WhatsApp thread, so staff see what was sent.
    const thread = await db.query("select m.body, c.customer_handle from messages m join conversations c on c.id = m.conversation_id");
    expect(thread.rows[0].customer_handle).toBe("923001234567");
    expect(thread.rows[0].body).toContain("thank you for your order #1041");
  });

  it("never messages card orders, cancelled orders, orders from before it was switched on, or orders with no phone", async () => {
    await codOn(hoursAgo(1));
    const { run, sent } = sync([
      shopify(order({ externalId: "a", paymentMethods: ["shopify_payments"] })),
      shopify(order({ externalId: "b", cancelled: true })),
      shopify(order({ externalId: "c", placedAt: hoursAgo(2) })),
      shopify(order({ externalId: "d", phoneRaw: "n/a" })),
    ]);
    await run;
    expect(sent).toHaveLength(0);
    const rows = await db.query("select external_id, cod_status, cod_detail from store_orders order by external_id");
    expect(rows.rows.map((r) => [r.external_id, r.cod_status])).toEqual([
      ["a", "not_cod"],
      ["b", "not_sent"],
      ["c", "not_sent"],
      ["d", "not_sent"],
    ]);
  });

  it("waits (does not fail orders) while Meta has not approved the template", async () => {
    await codOn();
    const { run, sent } = sync([shopify(order())], { ready: false });
    const r = await run;
    expect(sent).toHaveLength(0);
    expect(r.problem).toContain("not approved yet");
    expect((await orderRow())[0]).toMatchObject({ cod_status: "awaiting", confirmation_sent_at: null });
  });

  it("reminds once, then gives up", async () => {
    await codOn();
    await sync([shopify(order())]).run;
    const later = sync([], { now: new Date(NOW.getTime() + 7 * 3_600_000) });
    expect((await later.run).reminded).toBe(1);
    expect(later.sent).toHaveLength(1);
    const again = sync([], { now: new Date(NOW.getTime() + 8 * 3_600_000) });
    expect((await again.run).reminded).toBe(0);
    const end = sync([], { now: new Date(NOW.getTime() + 25 * 3_600_000) });
    expect((await end.run).gaveUp).toBe(1);
    expect((await orderRow())[0].cod_status).toBe("no_reply");
  });

  it("marks one number's permanent failure as not sent, but leaves orders waiting on an account-level failure", async () => {
    await codOn();
    const notOnWhatsApp = sync([shopify(order())], {
      send: async () => {
        throw new PermanentSendError("not on WhatsApp", "number_not_registered");
      },
    });
    expect((await notOnWhatsApp.run).failed).toBe(1);
    expect((await orderRow())[0]).toMatchObject({ cod_status: "not_sent" });

    await reset(db);
    await codOn();
    const paused = sync([shopify(order({ externalId: "x" })), shopify(order({ externalId: "y", phoneRaw: "0300 7654321" }))], {
      send: async () => {
        throw new PermanentSendError("template paused", "template_paused");
      },
    });
    const r = await paused.run;
    expect(r.problem).toContain("template paused");
    expect((await orderRow()).map((o) => o.cod_status)).toEqual(["awaiting", "awaiting"]);
  });

  it("retries a transient failure on the next run", async () => {
    await codOn();
    const flaky = sync([shopify(order())], {
      send: async () => {
        throw new TransientSendError("Meta is down", "unavailable");
      },
    });
    expect((await flaky.run).problem).toContain("Meta is down");
    expect((await orderRow())[0]).toMatchObject({ cod_status: "awaiting", confirmation_sent_at: null });
    expect((await sync([]).run).sent).toBe(1);
  });

  it("keeps an existing order's status when the store reports it again", async () => {
    await codOn();
    await sync([shopify(order())]).run;
    await db.query("update store_orders set cod_status = 'confirmed'");
    await sync([shopify(order())]).run;
    expect((await orderRow())[0].cod_status).toBe("confirmed");
  });

  it("stamps activeFrom when switched on without one, so past orders are never messaged", async () => {
    await setSetting(db, "modules", ["cod"]);
    const { run, sent } = sync([shopify(order({ placedAt: hoursAgo(3) }))]);
    await run;
    expect((await getCodSettings(db)).activeFrom).toBe(NOW.toISOString());
    expect(sent).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// The customer taps a button.
// ---------------------------------------------------------------------------------------------

const noAi = {
  classifier: fakeClassifier(classification({ intent: "policy_question" })),
  answerer: fakeAnswerer({ canAnswer: false, reply: "", citations: [], confidence: "low" }),
  orders: null,
};

async function sentOrder(): Promise<string> {
  await codOn();
  await setSetting(db, "mode", "autopilot");
  await sync([shopify(order())]).run;
  return (await orderRow())[0].id as string;
}

async function tap(orderId: string, action: "confirm" | "cancel" | "talk", from = "923001234567", label = "Confirm order") {
  const conversationId = await ensureConversation(db, { channel: "whatsapp", customerName: "Ayesha", customerHandle: from });
  const { messageId } = await insertInboundMessage(db, {
    conversationId,
    channel: "whatsapp",
    body: label,
    providerMessageId: `wamid.tap.${action}.${from}`,
    buttonPayload: codPayload(orderId, action),
  });
  return processInboundMessage(db, messageId, noAi, NOW);
}

describe("COD button taps", () => {
  it("Confirm confirms the order and thanks the customer (fixed text, no AI)", async () => {
    const id = await sentOrder();
    const r = await tap(id, "confirm");
    expect(r.status).toBe("processed");
    if (r.status !== "processed") return;
    expect(r.outcome).toMatchObject({ decision: "auto_reply", confidence: "template" });
    if (r.outcome.decision === "auto_reply") expect(r.outcome.reply).toContain("#1041 is confirmed");
    expect((await orderRow())[0]).toMatchObject({ cod_status: "confirmed" });
  });

  it("Confirm in shadow mode is a draft for staff", async () => {
    const id = await sentOrder();
    await setSetting(db, "mode", "shadow");
    const r = await tap(id, "confirm");
    expect(r.status === "processed" && r.outcome.decision).toBe("draft");
  });

  it("Cancel never cancels: the order is marked and a person gets it (invariant 2)", async () => {
    const id = await sentOrder();
    const r = await tap(id, "cancel", "923001234567", "Cancel order");
    if (r.status !== "processed") throw new Error("not processed");
    expect(r.outcome).toMatchObject({ decision: "escalate", reason: "order_change_unsupported" });
    if (r.outcome.decision === "escalate") expect(r.outcome.holdingText).not.toMatch(/cancelled|refund/i);
    expect((await orderRow())[0]).toMatchObject({ cod_status: "cancel_requested" });
  });

  it("a tap from another number is not trusted: it goes to the normal pipeline (invariant 4)", async () => {
    const id = await sentOrder();
    const r = await tap(id, "confirm", "923009999999");
    if (r.status !== "processed") throw new Error("not processed");
    expect(r.outcome.decision).not.toBe("auto_reply");
    expect((await orderRow())[0]).toMatchObject({ cod_status: "awaiting" });
  });

  it("Talk to us is an ordinary conversation for the AI", async () => {
    const id = await sentOrder();
    const r = await tap(id, "talk", "923001234567", "Talk to us");
    if (r.status !== "processed") throw new Error("not processed");
    expect(r.outcome.decision).toBe("escalate"); // the fake AI cannot answer
    expect((await orderRow())[0]).toMatchObject({ cod_status: "awaiting" });
  });

  it("ignores taps when the COD module has been switched off", async () => {
    const id = await sentOrder();
    await setSetting(db, "modules", []);
    await tap(id, "confirm");
    expect((await orderRow())[0]).toMatchObject({ cod_status: "awaiting" });
  });
});
