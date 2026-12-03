import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { COD_TEMPLATE, ORDER_SYNC_LOOKBACK_HOURS } from "../config/notifications.ts";
import { getCodSettings, getEnabledModules, setSetting, type CodSettings } from "../db/settings.ts";
import { recordTemplateMessage, renderTemplate } from "../db/repo.ts";
import { PermanentSendError } from "../channels/types.ts";
import { sendWhatsAppTemplate, type TemplateSend } from "../channels/whatsapp/template-send.ts";
import { templateReady } from "../channels/whatsapp/template-status.ts";
import { normaliseShopDomain } from "../integrations/shopify/client.ts";
import { fetchRecentShopifyOrders } from "../integrations/shopify/orders.ts";
import { fetchRecentWooOrders, wooCredentials } from "../integrations/woocommerce/client.ts";
import {
  codPayload,
  codTemplateValues,
  isCodOrder,
  itemsSummary,
  nextCodStep,
  toCents,
  toWhatsAppNumber,
  type StoreOrderInput,
} from "./cod.ts";

// One sync of the client's orders: fetch what is new from the store(s), then move each COD order
// along (first message, one reminder, give up). Run every few minutes by a Trigger.dev schedule.
// Read-only in the store. Nothing here ever cancels or changes an order (invariant 2).

export type Source = "shopify" | "woocommerce";
export type FoundOrder = { source: Source; order: StoreOrderInput };

export type CodSyncDeps = {
  fetchOrders?: (since: Date) => Promise<{ found: FoundOrder[]; errors: string[] }>;
  sendTemplate?: (send: TemplateSend) => Promise<{ providerMessageId: string }>;
  templateReady?: () => Promise<{ ready: true } | { ready: false; reason: string }>;
  now?: Date;
};

export type CodSyncResult = {
  skipped?: string;
  fetched: number;
  sent: number;
  reminded: number;
  gaveUp: number;
  expired: number;
  failed: number;
  // Something a person should fix (refused token, template not approved). Owner alerts read it.
  problem: string | null;
};

// This client's stores, from env. Each that is configured is read; an error from one does not stop
// the other.
export async function fetchFromStores(since: Date): Promise<{ found: FoundOrder[]; errors: string[] }> {
  const found: FoundOrder[] = [];
  const errors: string[] = [];
  const domain = normaliseShopDomain(env().SHOPIFY_SHOP_DOMAIN ?? "");
  const token = env().SHOPIFY_ACCESS_TOKEN;
  if (domain && token) {
    const r = await fetchRecentShopifyOrders({ shopDomain: domain, accessToken: token }, since);
    if (r.ok) found.push(...r.orders.map((order) => ({ source: "shopify" as const, order })));
    else errors.push(`Shopify: ${r.error}`);
  }
  try {
    const woo = wooCredentials();
    if (woo) {
      const r = await fetchRecentWooOrders(woo, since);
      if (r.ok) found.push(...r.orders.map((order) => ({ source: "woocommerce" as const, order })));
      else errors.push(`WooCommerce: ${r.error}`);
    }
  } catch (error) {
    errors.push(`WooCommerce: ${(error as Error).message}`);
  }
  if (!(domain && token) && !env().WOOCOMMERCE_SITE_URL) errors.push("No store is connected (set Shopify or WooCommerce in the environment).");
  return { found, errors };
}

const empty = (): Omit<CodSyncResult, "problem"> => ({ fetched: 0, sent: 0, reminded: 0, gaveUp: 0, expired: 0, failed: 0 });

export async function syncCodOrders(db: pg.Pool, deps: CodSyncDeps = {}): Promise<CodSyncResult> {
  const now = deps.now ?? new Date();
  const modules = await getEnabledModules(db);
  if (!modules.includes("cod")) return { ...empty(), skipped: "COD confirmation is off", problem: null };

  let settings = await getCodSettings(db);
  // Switched on outside the settings page (no stamp): start from now, never from the past.
  if (!settings.activeFrom) {
    settings = { ...settings, activeFrom: now.toISOString() };
    await setSetting(db, "cod", settings);
  }
  const activeFrom = new Date(settings.activeFrom!);
  const lookback = new Date(now.getTime() - ORDER_SYNC_LOOKBACK_HOURS * 3_600_000);
  // An hour before activation, so an order placed moments before is still stored (as not_sent).
  const since = new Date(Math.max(lookback.getTime(), activeFrom.getTime() - 3_600_000));

  const { found, errors } = await (deps.fetchOrders ?? fetchFromStores)(since);
  await storeOrders(db, found, settings, now);

  const steps = await advanceCodOrders(db, settings, deps, now);
  const problem = [...errors, ...(steps.problem ? [steps.problem] : [])].join(" · ") || null;
  return { ...steps.counts, fetched: found.length, problem };
}

async function storeOrders(db: pg.Pool, found: FoundOrder[], settings: CodSettings, now: Date): Promise<void> {
  const activeFrom = new Date(settings.activeFrom!).getTime();
  for (const { source, order } of found) {
    const cod = isCodOrder(order.paymentMethods, settings.gateways);
    const phone = toWhatsAppNumber(order.phoneRaw, clientConfig.phoneCountryCode);
    let status = "not_cod";
    let detail: string | null = null;
    if (cod) {
      if (order.cancelled) [status, detail] = ["not_sent", "Cancelled in the store"];
      else if (new Date(order.placedAt).getTime() < activeFrom) [status, detail] = ["not_sent", "Placed before COD confirmation was switched on"];
      else if (!phone) [status, detail] = ["not_sent", "No usable phone number on the order"];
      else status = "awaiting";
    }
    // New orders only: an order already here keeps the status its conversation gave it.
    await db.query(
      "insert into store_orders (source, external_id, order_number, customer_name, phone, email, total_cents, currency," +
        " payment_method, is_cod, items_summary, placed_at, cod_status, cod_detail)" +
        " values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict (source, external_id) do nothing",
      [
        source,
        order.externalId,
        order.orderNumber.slice(0, 100),
        order.customerName,
        phone,
        order.email,
        toCents(order.total),
        order.currency,
        order.paymentMethods.join(", ").slice(0, 200) || null,
        cod,
        itemsSummary(order.items),
        order.placedAt,
        status,
        detail,
      ],
    );
    // Cancelled in the store before we wrote to the customer: never messaged.
    if (order.cancelled) {
      await db.query(
        "update store_orders set cod_status = 'not_sent', cod_detail = 'Cancelled in the store', updated_at = $3" +
          " where source = $1 and external_id = $2 and cod_status = 'awaiting' and confirmation_sent_at is null",
        [source, order.externalId, now],
      );
    }
  }
}

// A send error that would fail every message the same way, as opposed to one number's problem.
export function accountLevel(code: string): boolean {
  return code.startsWith("template_") || code === "not_configured" || code === "credentials" || code === "permission_denied";
}

type AwaitingRow = {
  id: string;
  order_number: string;
  customer_name: string | null;
  phone: string | null;
  items_summary: string;
  total_cents: string | null; // bigint comes back as text
  currency: string | null;
  placed_at: Date;
  cod_status: string;
  confirmation_sent_at: Date | null;
  reminder_sent_at: Date | null;
};

async function advanceCodOrders(
  db: pg.Pool,
  settings: CodSettings,
  deps: CodSyncDeps,
  now: Date,
): Promise<{ counts: Omit<CodSyncResult, "problem" | "fetched" | "skipped">; problem: string | null }> {
  const counts = { sent: 0, reminded: 0, gaveUp: 0, expired: 0, failed: 0 };
  const { rows } = await db.query<AwaitingRow>(
    "select id, order_number, customer_name, phone, items_summary, total_cents::text, currency, placed_at, cod_status," +
      " confirmation_sent_at, reminder_sent_at from store_orders where cod_status = 'awaiting' order by placed_at limit 50",
  );
  if (!rows.length) return { counts, problem: null };

  // Until Meta approves the template nothing is sent, and nothing is marked failed either: orders
  // wait, and only expire if approval takes longer than the give-up time.
  const readiness = await (deps.templateReady ?? (() => templateReady(db, COD_TEMPLATE.name, COD_TEMPLATE.language)))();
  let problem: string | null = readiness.ready ? null : readiness.reason;
  let templateOk = readiness.ready;
  const send = deps.sendTemplate ?? ((s: TemplateSend) => sendWhatsAppTemplate(s));

  for (const o of rows) {
    const step = nextCodStep(
      {
        codStatus: o.cod_status,
        placedAt: new Date(o.placed_at).toISOString(),
        confirmationSentAt: o.confirmation_sent_at ? new Date(o.confirmation_sent_at).toISOString() : null,
        reminderSentAt: o.reminder_sent_at ? new Date(o.reminder_sent_at).toISOString() : null,
      },
      { reminderHours: settings.reminderHours, giveUpHours: settings.giveUpHours },
      now,
    );
    if (step === "give_up") {
      await db.query("update store_orders set cod_status = 'no_reply', updated_at = $2 where id = $1", [o.id, now]);
      counts.gaveUp += 1;
      continue;
    }
    if (step === "expire") {
      await db.query(
        "update store_orders set cod_status = 'not_sent', cod_detail = 'Too old to confirm by the time it could be sent', updated_at = $2 where id = $1",
        [o.id, now],
      );
      counts.expired += 1;
      continue;
    }
    if ((step !== "send" && step !== "remind") || !templateOk || !o.phone) continue;

    const values = codTemplateValues(
      {
        customerName: o.customer_name,
        orderNumber: o.order_number,
        itemsSummary: o.items_summary,
        totalCents: o.total_cents === null ? null : Number(o.total_cents),
        currency: o.currency,
      },
      clientConfig.businessName,
    );
    try {
      const { providerMessageId } = await send({
        to: o.phone,
        name: COD_TEMPLATE.name,
        language: COD_TEMPLATE.language,
        bodyParams: values,
        buttonPayloads: [codPayload(o.id, "confirm"), codPayload(o.id, "cancel"), codPayload(o.id, "talk")],
      });
      await db.query(
        step === "send"
          ? "update store_orders set confirmation_sent_at = $2, updated_at = $2 where id = $1"
          : "update store_orders set reminder_sent_at = $2, updated_at = $2 where id = $1",
        [o.id, now],
      );
      await recordTemplateMessage(db, {
        phone: o.phone,
        customerName: o.customer_name,
        body: renderTemplate(COD_TEMPLATE.body, values),
        providerMessageId,
      });
      counts[step === "send" ? "sent" : "reminded"] += 1;
    } catch (error) {
      const message = (error as Error).message;
      problem ??= message;
      if (error instanceof PermanentSendError && accountLevel(error.code)) {
        // The template or the WhatsApp account is the problem (paused template, refused token):
        // no order is at fault, so stop sending this run and leave every order waiting.
        templateOk = false;
      } else if (error instanceof PermanentSendError) {
        // This number can never get it (not on WhatsApp). A failed first message shows the order as
        // not sent, with the reason; a failed reminder leaves the order as it is.
        if (step === "send") {
          await db.query("update store_orders set cod_status = 'not_sent', cod_detail = $2, updated_at = $3 where id = $1", [
            o.id,
            message.slice(0, 300),
            now,
          ]);
        }
        counts.failed += 1;
      }
      // Transient: tried again on the next sync.
    }
  }
  return { counts, problem };
}
