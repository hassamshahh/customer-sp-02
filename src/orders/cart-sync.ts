import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { env } from "../config/env.ts";
import { ORDER_SYNC_LOOKBACK_HOURS, isSystemTemplate } from "../config/notifications.ts";
import { getCartSettings, getEnabledModules, setSetting } from "../db/settings.ts";
import { recordTemplateMessage } from "../db/repo.ts";
import { PermanentSendError } from "../channels/types.ts";
import { sendWhatsAppTemplate, type TemplateSend } from "../channels/whatsapp/template-send.ts";
import { templateReady } from "../channels/whatsapp/template-status.ts";
import { normaliseShopDomain } from "../integrations/shopify/client.ts";
import { fetchAbandonedCheckouts, type CheckoutInput } from "../integrations/shopify/checkouts.ts";
import { cartStep, cartValues } from "./carts.ts";
import { accountLevel } from "./cod-sync.ts";
import { itemsSummary, toCents, toWhatsAppNumber } from "./cod.ts";

// One sync of abandoned Shopify checkouts: store new ones, then remind, skip or mark recovered.
// A reminder is marketing, so it only ever goes to an opted-in contact (a STOP always wins).

export type CartSyncDeps = {
  fetchCheckouts?: (since: Date) => Promise<{ ok: true; checkouts: CheckoutInput[] } | { ok: false; error: string }>;
  sendTemplate?: (send: TemplateSend) => Promise<{ providerMessageId: string }>;
  templateReady?: (name: string, language: string) => Promise<{ ready: true } | { ready: false; reason: string }>;
  now?: Date;
};

export type CartSyncResult = { skipped?: string; reminded: number; skipped_carts: number; recovered: number; problem: string | null };

function liveFetch(since: Date) {
  const domain = normaliseShopDomain(env().SHOPIFY_SHOP_DOMAIN ?? "");
  const token = env().SHOPIFY_ACCESS_TOKEN;
  if (!domain || !token) return Promise.resolve({ ok: false as const, error: "Connect Shopify (SHOPIFY_SHOP_DOMAIN, SHOPIFY_ACCESS_TOKEN) to use cart reminders." });
  return fetchAbandonedCheckouts({ shopDomain: domain, accessToken: token }, since);
}

export async function syncCarts(db: pg.Pool, deps: CartSyncDeps = {}): Promise<CartSyncResult> {
  const now = deps.now ?? new Date();
  const result: CartSyncResult = { reminded: 0, skipped_carts: 0, recovered: 0, problem: null };
  if (!(await getEnabledModules(db)).includes("carts")) return { ...result, skipped: "cart reminders are off" };

  let settings = await getCartSettings(db);
  const templateName = settings.templateName;
  if (!templateName) return { ...result, skipped: "no template chosen", problem: "Cart reminders are on but no template is chosen." };
  if (isSystemTemplate(templateName)) {
    return { ...result, skipped: "system template", problem: "Cart reminders cannot use a system template; choose a marketing template." };
  }
  if (!settings.activeFrom) {
    settings = { ...settings, activeFrom: now.toISOString() };
    await setSetting(db, "carts", settings);
  }
  const activeFrom = new Date(settings.activeFrom!);
  const since = new Date(Math.max(now.getTime() - ORDER_SYNC_LOOKBACK_HOURS * 3_600_000, activeFrom.getTime()));

  const fetched = await (deps.fetchCheckouts ?? liveFetch)(since);
  let problem: string | null = fetched.ok ? null : fetched.error;

  if (fetched.ok) {
    for (const c of fetched.checkouts.filter((x) => new Date(x.abandonedAt) >= activeFrom)) {
      await db.query(
        "insert into abandoned_carts (external_id, phone, customer_name, total_cents, currency, recovery_url, items_summary, abandoned_at, status)" +
          " values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (external_id) do nothing",
        [
          c.externalId,
          toWhatsAppNumber(c.phoneRaw, clientConfig.phoneCountryCode),
          c.customerName,
          toCents(c.total),
          c.currency,
          c.recoveryUrl,
          itemsSummary(c.items),
          c.abandonedAt,
          c.completed ? "recovered" : "waiting",
        ],
      );
      // A checkout completed since we stored it.
      if (c.completed) {
        await db.query("update abandoned_carts set status = 'recovered', updated_at = $2 where external_id = $1 and status = 'waiting'", [
          c.externalId,
          now,
        ]);
      }
    }
  }

  const readiness = await (deps.templateReady ?? ((n, l) => templateReady(db, n, l)))(templateName, settings.templateLanguage);
  let ready = readiness.ready;
  if (!readiness.ready) problem ??= readiness.reason;
  const send = deps.sendTemplate ?? ((s: TemplateSend) => sendWhatsAppTemplate(s));

  const { rows: carts } = await db.query<{
    id: string;
    phone: string | null;
    customer_name: string | null;
    total_cents: string | null;
    currency: string | null;
    recovery_url: string | null;
    abandoned_at: Date;
    status: string;
    opted_in: boolean;
    ordered_since: boolean;
  }>(
    "select c.id, c.phone, c.customer_name, c.total_cents::text, c.currency, c.recovery_url, c.abandoned_at, c.status," +
      " coalesce((select consent = 'opted_in' from contacts k where k.phone = c.phone), false) as opted_in," +
      " exists (select 1 from store_orders o where o.phone = c.phone and o.placed_at >= c.abandoned_at) as ordered_since" +
      " from abandoned_carts c where c.status = 'waiting' order by c.abandoned_at limit 50",
  );

  for (const cart of carts) {
    const step = cartStep(
      { status: cart.status, abandonedAt: new Date(cart.abandoned_at).toISOString(), phone: cart.phone, recoveryUrl: cart.recovery_url },
      { delayHours: settings.delayHours, now, optedIn: cart.opted_in, orderedSince: cart.ordered_since },
    );
    if (step.action === "recovered" || step.action === "skip") {
      await db.query("update abandoned_carts set status = $2, detail = $3, updated_at = $4 where id = $1", [
        cart.id,
        step.action === "recovered" ? "recovered" : "skipped",
        step.action === "skip" ? step.reason : null,
        now,
      ]);
      if (step.action === "recovered") result.recovered += 1;
      else result.skipped_carts += 1;
      continue;
    }
    if (step.action !== "remind" || !ready) continue;

    const values = cartValues(settings.variables, {
      customerName: cart.customer_name,
      recoveryUrl: cart.recovery_url,
      totalCents: cart.total_cents === null ? null : Number(cart.total_cents),
      currency: cart.currency,
    });
    try {
      const { providerMessageId } = await send({ to: cart.phone!, name: templateName, language: settings.templateLanguage, bodyParams: values });
      await db.query("update abandoned_carts set status = 'reminded', reminded_at = $2, updated_at = $2 where id = $1", [cart.id, now]);
      await recordTemplateMessage(db, {
        phone: cart.phone!,
        customerName: cart.customer_name,
        body: `[Cart reminder: ${templateName}] ${values.join(" · ")}`,
        providerMessageId,
      });
      result.reminded += 1;
    } catch (error) {
      const message = (error as Error).message;
      problem ??= message;
      if (error instanceof PermanentSendError && accountLevel(error.code)) {
        ready = false;
      } else if (error instanceof PermanentSendError) {
        await db.query("update abandoned_carts set status = 'skipped', detail = $2, updated_at = $3 where id = $1", [cart.id, message.slice(0, 300), now]);
        result.skipped_carts += 1;
      }
    }
  }
  return { ...result, problem };
}
