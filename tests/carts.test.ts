import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { syncCarts } from "../src/orders/cart-sync.ts";
import type { CheckoutInput } from "../src/integrations/shopify/checkouts.ts";
import { getCartSettings, setSetting } from "../src/db/settings.ts";
import { setConsent } from "../src/db/contacts.ts";
import type { TemplateSend } from "../src/channels/whatsapp/template-send.ts";
import { reset, testPool } from "./helpers.ts";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await reset(db);
});

const NOW = new Date("2026-11-10T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function checkout(over: Partial<CheckoutInput> = {}): CheckoutInput {
  return {
    externalId: "gid://shopify/AbandonedCheckout/1",
    customerName: "Ayesha Khan",
    phoneRaw: "0300 1234567",
    total: "4500.00",
    currency: "PKR",
    recoveryUrl: "https://kapra.myshopify.com/cart/c/abc",
    items: [{ name: "Lawn suit", quantity: 1 }],
    abandonedAt: hoursAgo(2),
    completed: false,
    ...over,
  };
}

async function cartsOn(over: Record<string, unknown> = {}) {
  await setSetting(db, "modules", ["carts"]);
  await setSetting(db, "carts", {
    ...(await getCartSettings(db)),
    templateName: "cart_reminder",
    variables: ["{name}", "{link}"],
    activeFrom: hoursAgo(10),
    ...over,
  });
}

function sync(checkouts: CheckoutInput[], ready = true) {
  const sent: TemplateSend[] = [];
  const run = syncCarts(db, {
    now: NOW,
    fetchCheckouts: async () => ({ ok: true, checkouts }),
    templateReady: async () => (ready ? { ready: true } : { ready: false, reason: "pending review" }),
    sendTemplate: async (s) => {
      sent.push(s);
      return { providerMessageId: `wamid.cart.${sent.length}` };
    },
  });
  return { run, sent };
}

const status = async () => (await db.query("select status, detail from abandoned_carts")).rows[0];

describe("abandoned-cart reminders", () => {
  it("does nothing while off, or with no template chosen", async () => {
    expect((await sync([checkout()]).run).skipped).toBe("cart reminders are off");
    await setSetting(db, "modules", ["carts"]);
    const r = await sync([checkout()]).run;
    expect(r.skipped).toBe("no template chosen");
    expect(r.problem).toContain("no template");
  });

  it("reminds an opted-in customer once, with their name and the cart link", async () => {
    await cartsOn();
    await setConsent(db, { phone: "923001234567", consent: "opted_in", source: "import" });
    const { run, sent } = sync([checkout()]);
    expect((await run).reminded).toBe(1);
    expect(sent[0]).toMatchObject({ to: "923001234567", name: "cart_reminder", bodyParams: ["Ayesha", "https://kapra.myshopify.com/cart/c/abc"] });
    expect(await status()).toMatchObject({ status: "reminded" });
    expect((await sync([checkout()]).run).reminded).toBe(0);
  });

  // A reminder is marketing: no consent, no message. A STOP always wins.
  it("skips customers who have not opted in, or who opted out", async () => {
    await cartsOn();
    const { run, sent } = sync([checkout()]);
    await run;
    expect(sent).toHaveLength(0);
    expect((await status()).detail).toContain("agreed");

    await reset(db);
    await cartsOn();
    await setConsent(db, { phone: "923001234567", consent: "opted_out", source: "stop" });
    const again = sync([checkout()]);
    await again.run;
    expect(again.sent).toHaveLength(0);
  });

  it("leaves alone a cart that became an order", async () => {
    await cartsOn();
    await setConsent(db, { phone: "923001234567", consent: "opted_in", source: "import" });
    const { run, sent } = sync([checkout({ completed: true })]);
    await run;
    expect(sent).toHaveLength(0);
    expect((await status()).status).toBe("recovered");
  });

  it("waits while the template is not approved", async () => {
    await cartsOn();
    await setConsent(db, { phone: "923001234567", consent: "opted_in", source: "import" });
    const { run, sent } = sync([checkout()], false);
    expect((await run).problem).toContain("pending review");
    expect(sent).toHaveLength(0);
    expect((await status()).status).toBe("waiting");
  });

  it("refuses a system template", async () => {
    await cartsOn({ templateName: "maton_cod_confirm" });
    expect((await sync([checkout()]).run).skipped).toBe("system template");
  });

  it("ignores checkouts from before it was switched on", async () => {
    await cartsOn({ activeFrom: hoursAgo(1) });
    await sync([checkout({ abandonedAt: hoursAgo(2) })]).run;
    expect((await db.query("select 1 from abandoned_carts")).rows).toHaveLength(0);
  });
});
