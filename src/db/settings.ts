import type pg from "pg";
import { z } from "zod";
import type { Queryable } from "./client.ts";
import type { BusinessHours } from "../core/business-hours.ts";
import type { Mode } from "../core/policy.ts";
import { MODULES, type ModuleName } from "../config/client.ts";

// Client-editable runtime settings live in the `settings` table (one row per key), so the settings
// page and the CLI change behaviour without a redeploy. Fixed facts stay in client/config.ts.

const ModeSchema = z.enum(["shadow", "autopilot"]);
const BusinessHoursSchema = z.object({
  timezone: z.string(),
  days: z.array(z.number().int().min(0).max(6)),
  open: z.string(),
  close: z.string(),
});

export async function getSetting<T>(db: Queryable, key: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
  const { rows } = await db.query<{ value: unknown }>("select value from settings where key = $1", [key]);
  if (rows.length === 0) return fallback;
  const parsed = schema.safeParse(rows[0]!.value);
  return parsed.success ? parsed.data : fallback;
}

export async function setSetting(db: Queryable, key: string, value: unknown): Promise<void> {
  await db.query(
    "insert into settings (key, value, updated_at) values ($1, $2, now()) on conflict (key) do update set value = excluded.value, updated_at = now()",
    [key, JSON.stringify(value)],
  );
}

// New deployments start in shadow mode (CLAUDE.md): AI suggests, a human sends, until the owner
// switches to autopilot.
export function getMode(db: Queryable): Promise<Mode> {
  return getSetting(db, "mode", ModeSchema, "shadow");
}

// Null means always open (the holding reply then names no return time).
export function getBusinessHours(db: Queryable): Promise<BusinessHours | null> {
  return getSetting<BusinessHours | null>(db, "business_hours", BusinessHoursSchema.nullable(), null);
}

// Which optional modules are switched on. A module must also be built into this deployment
// (client/config.ts `modules`); this is the runtime on/off within that.
export function getEnabledModules(db: Queryable): Promise<ModuleName[]> {
  return getSetting<ModuleName[]>(db, "modules", z.array(z.enum(MODULES)), []);
}

// Welcome menu (owner-written numbered menu). Stored under the 'welcome_menu' key; null when the
// client has not set one up.
import type { MenuSettings } from "../core/menu.ts";
const MenuOptionSchema = z.union([
  z.object({ label: z.string(), action: z.literal("text"), text: z.string() }),
  z.object({ label: z.string(), action: z.literal("article"), articleId: z.string() }),
  z.object({ label: z.string(), action: z.literal("handoff") }),
]);
const MenuSettingsSchema = z.object({
  enabled: z.boolean(),
  keywords: z.array(z.string()),
  intro: z.string(),
  options: z.array(MenuOptionSchema),
});
export function getMenuSettings(db: Queryable): Promise<MenuSettings | null> {
  return getSetting<MenuSettings | null>(db, "welcome_menu", MenuSettingsSchema.nullable(), null);
}

// Cash-on-delivery confirmation. activeFrom is stamped when the module is switched on, so switching
// it on never messages orders placed before then.
export type CodSettings = {
  reminderHours: number; // one reminder this long after the first message; 0 = none
  giveUpHours: number; // then "no reply"
  gateways: string[]; // how the store names cash on delivery
  activeFrom: string | null;
};
export const COD_DEFAULTS: CodSettings = { reminderHours: 6, giveUpHours: 24, gateways: ["cash on delivery", "cod"], activeFrom: null };
const CodSettingsSchema = z
  .object({
    reminderHours: z.number().int().min(0).max(72),
    giveUpHours: z.number().int().min(1).max(168),
    gateways: z.array(z.string()),
    activeFrom: z.string().nullable(),
  })
  .refine((s) => s.reminderHours === 0 || s.giveUpHours > s.reminderHours);
export function getCodSettings(db: Queryable): Promise<CodSettings> {
  return getSetting(db, "cod", CodSettingsSchema, COD_DEFAULTS);
}
export function codSettingsProblem(s: CodSettings): string | null {
  return CodSettingsSchema.safeParse(s).success ? null : "Reminder must be 0–72 hours, give-up 1–168 hours and later than the reminder.";
}

// Abandoned-cart reminders: an approved marketing template of the client's, and one value per
// placeholder ({name}, {link}, {total} filled per cart).
export type CartSettings = {
  delayHours: number;
  templateName: string | null;
  templateLanguage: string;
  variables: string[];
  activeFrom: string | null;
};
export const CART_DEFAULTS: CartSettings = { delayHours: 1, templateName: null, templateLanguage: "en", variables: [], activeFrom: null };
const CartSettingsSchema = z.object({
  delayHours: z.number().int().min(1).max(48),
  templateName: z.string().nullable(),
  templateLanguage: z.string(),
  variables: z.array(z.string()),
  activeFrom: z.string().nullable(),
});
export function getCartSettings(db: Queryable): Promise<CartSettings> {
  return getSetting(db, "carts", CartSettingsSchema, CART_DEFAULTS);
}

// Stamp activeFrom on modules that have just been switched on (and clear it on ones switched off),
// so turning COD or carts on only ever acts on orders and checkouts from that moment.
export async function stampModuleActivation(db: Queryable, before: ModuleName[], after: ModuleName[], now = new Date()): Promise<void> {
  const changed = (m: ModuleName) => before.includes(m) !== after.includes(m);
  if (changed("cod")) {
    const s = await getCodSettings(db);
    await setSetting(db, "cod", { ...s, activeFrom: after.includes("cod") ? now.toISOString() : null });
  }
  if (changed("carts")) {
    const s = await getCartSettings(db);
    await setSetting(db, "carts", { ...s, activeFrom: after.includes("carts") ? now.toISOString() : null });
  }
}
